import { Request, Response } from 'express';
import { PartnerCategoryCatalogService } from '../services/PartnerCategoryCatalogService';

const FILTER_ONLY_CATEGORY_IDS = new Set(['home_services', 'event_services']);

export class PartnerCategoryCatalogController {
  static async listPublic(_req: Request, res: Response): Promise<void> {
    const data = (await PartnerCategoryCatalogService.list()).filter(
      (category) => !FILTER_ONLY_CATEGORY_IDS.has(category.id),
    );
    res.status(200).json({ success: true, data });
  }

  static async listForAdmin(req: Request, res: Response): Promise<void> {
    const data = await PartnerCategoryCatalogService.list(req.query.includeInactive === 'true');
    res.status(200).json({ success: true, data });
  }

  static async create(req: Request, res: Response): Promise<void> {
    const data = await PartnerCategoryCatalogService.create(req.body);
    res.status(201).json({ success: true, data });
  }

  static async update(req: Request, res: Response): Promise<void> {
    const data = await PartnerCategoryCatalogService.update(
      String(req.params.categoryId),
      req.body,
    );
    res.status(200).json({ success: true, data });
  }

  static async setActive(req: Request, res: Response): Promise<void> {
    const data = await PartnerCategoryCatalogService.setActive(
      String(req.params.categoryId),
      req.body?.isActive,
    );
    res.status(200).json({ success: true, data });
  }
}
